/** Fixed-length ordered endpoints. Snow years use five half-open intervals.
 *
 * A record is the rank of its endpoints among all possible ones, every
 * endpoint sequence equally likely: the uniform model of the arithmetic codec
 * it replaced (arithmetic-interval-codec.js, kept for reference), at the same
 * size (63.6 of 64 bits for five depths), coded exactly with integers.
 *
 * The 2n endpoints s0 ≤ … ≤ s(n-1) ≤ e(n-1) ≤ … ≤ e0, each 0 … days-1, are a
 * nondecreasing sequence a_0 … a_(2n-1); the rank is that of the mirrored
 * sequence a'_j = days-1 - a_(2n-1-j) in the combinatorial number system,
 * Σ_j C(a'_j + j, j + 1), stored big-endian in bitLength bits. Mirroring makes
 * the first endpoints (season starts) the most significant bits, as in the
 * arithmetic code, so neighbouring cells' records share leading bytes, which
 * deflate finds: 466.8 KB against the arithmetic codec's 471.8 KB on 12 real
 * winters (data/benchmarks/winter-codecs). No floating point is involved, so
 * the same records come from the WGSL encoder and decoder there.
 *
 * Ranks are little-endian arrays of 32-bit limbs, two for five depths. */
const limbsOf=bits=>Math.max(1,Math.ceil(bits/32))
const GUESS_BITS=6,GUESS_ROW=65<<GUESS_BITS
export class NestedIntervalCodec {
  constructor(count, days=365) {
    if (!Number.isInteger(count) || count<1 || count>100 || ![365,366,367].includes(days)) throw new RangeError('Unsupported format');
    this.count=count;
    this.days=days;
    this.endpoints=2*count;
    const n=this.endpoints,top=days-1+n; // a'_j + j < top
    this.top=top;
    // C(m, k) for k = 1 … n and m < top, exact (BigInt once, here), then as
    // limbs: table[((k-1)*top + m)*limbs + i]. With n ≤ top/2 every entry is
    // at most C(top, n), the number of records.
    let column=new Array(n+1).fill(0n);column[0]=1n; // C(m, 0 … n) for m = 0
    const table=[];for(let k=0;k<n;k++)table.push(new Array(top))
    for(let m=0;m<top;m++){
      if(m>0){for(let k=Math.min(m,n);k>=1;k--)column[k]+=column[k-1];}
      for(let k=1;k<=n;k++)table[k-1][m]=column[k];
    }
    const total=column[n]+column[n-1]; // the number of records, C(top, n) = C(top-1, n) + C(top-1, n-1)
    this.bitLength=(total-1n).toString(2).length;
    this.byteLength=Math.ceil(this.bitLength/8);
    const L=this.limbs=limbsOf(total.toString(2).length);
    this.binomials=new Uint32Array(n*top*L);
    for(let k=0;k<n;k++)for(let m=0;m<top;m++){let v=table[k][m];for(let i=0;i<L;i++){this.binomials[(k*top+m)*L+i]=Number(v&0xFFFFFFFFn);v>>=32n;}}
    this.rank=new Uint32Array(L);
    // Two limbs (up to ten ranges): a table starts each endpoint's search
    // near its answer. guess[j*GUESS_ROW + bucket] is the largest b with
    // C(b, j+1) at most the smallest rank of the bucket (its bit length and
    // the GUESS_BITS bits after the leading one), so the decoder only steps
    // upwards from it, about once. 83 KB for five depths.
    if(L===2){
      const S=1<<GUESS_BITS,guess=this.guess=new Uint16Array(n*GUESS_ROW);
      for(let j=0;j<n;j++){
        let b=j;
        for(let t=0;t<GUESS_ROW;t++){
          const len=Math.floor(t/S),m=t%S;
          if(len<=GUESS_BITS&&m>=(1<<len)){guess[j*GUESS_ROW+t]=guess[j*GUESS_ROW+t-1];continue;} // no rank has this bucket
          let hi=0,lo=0;
          if(len<=GUESS_BITS)lo=m;else{const v=S|m,sh=len-1-GUESS_BITS;if(sh>=32)hi=(v<<(sh-32))>>>0;else{lo=(v<<sh)>>>0;hi=sh?v>>>(32-sh):0;}}
          while(b+1<top){const at=(j*top+b+1)*2,h=this.binomials[at+1];if(h<hi||(h===hi&&this.binomials[at]<=lo))b++;else break;}
          guess[j*GUESS_ROW+t]=b;
        }
      }
    }
  }

  /** The record of `intervals` ([[start, end], ...], nested). */
  encode(intervals) {
    const data=new Uint8Array(this.byteLength);
    this.encodeInto(intervals,data,0);
    return data;
  }

  /** Writes the record into data[offset ... offset+byteLength). Same bytes as
   * encode. */
  encodeInto(intervals,data,offset=0) {
    const k=this.count,n=this.endpoints,last=this.days-1,top=this.top,L=this.limbs,B=this.binomials,rank=this.rank;
    if(intervals.length!==k)throw new RangeError('Incorrect interval count');
    for(let i=0;i<k;i++){
      const [s,e]=intervals[i];
      if(!Number.isInteger(s)||!Number.isInteger(e)||s<0||e>=this.days||s>e||
         (i&&(s<intervals[i-1][0]||e>intervals[i-1][1])))throw new RangeError('Invalid nesting');
    }
    if(L===2){
      // two limbs (up to ten ranges): high and low word as numbers
      let hi=0,lo=0;
      for(let j=0;j<n;j++){
        const i=n-1-j,a=i<k?intervals[i][0]:intervals[n-1-i][1],at=(j*top+last-a+j)*2;
        lo+=B[at];hi+=B[at+1];if(lo>4294967295){lo-=4294967296;hi++;}
      }
      rank[0]=lo;rank[1]=hi;this.writeRank(data,offset);return;
    }
    rank.fill(0);
    for(let j=0;j<n;j++){
      // a'_j = last - a_(n-1-j); a_i is start i for i < k, else end n-1-i
      const i=n-1-j,a=i<k?intervals[i][0]:intervals[n-1-i][1],at=(j*top+last-a+j)*L;
      let carry=0;
      for(let l=0;l<L;l++){const sum=rank[l]+B[at+l]+carry;rank[l]=sum>>>0;carry=sum>4294967295?1:0;}
    }
    this.writeRank(data,offset);
  }

  // The rank as the record's bitLength bits, big-endian, then zero padding.
  writeRank(data,offset) {
    const rank=this.rank,bytes=this.byteLength,pad=8*bytes-this.bitLength;
    for(let b=0;b<bytes;b++){
      // byte b holds bits [8(bytes-1-b), 8(bytes-b)) of rank << pad
      const bit=8*(bytes-1-b)-pad;
      let v;
      if(bit<0)v=(rank[0]<<-bit)&255;
      else{const l=bit>>>5,sh=bit&31;v=rank[l]>>>sh;if(sh>24&&l+1<rank.length)v|=rank[l+1]<<(32-sh);v&=255;}
      data[offset+b]=v;
    }
  }

  readRank(data,offset) {
    const rank=this.rank,bytes=this.byteLength,pad=8*bytes-this.bitLength;
    rank.fill(0);
    for(let b=0;b<bytes;b++){
      const v=data[offset+b],bit=8*(bytes-1-b)-pad;
      if(bit<0){rank[0]|=v>>>-bit;continue;}
      const l=bit>>>5,sh=bit&31;rank[l]|=v<<sh;if(sh>24&&l+1<rank.length)rank[l+1]|=v>>>(32-sh);
    }
    for(let l=0;l<rank.length;l++)rank[l]>>>=0;
  }

  /** [[start, end], ...] of a record. */
  decode(data) {
    if(data.length<this.byteLength)throw new RangeError('Truncated record');
    const flat=this.decodeInto(data,0,new Array(this.endpoints));
    return Array.from({length:this.count},(_,i)=>[flat[2*i],flat[2*i+1]]);
  }

  /** Decodes the record at data[offset] into out[outOffset ...] as start0,
   * end0, start1, end1, ...; returns out. Bytes after the record may be
   * anything. */
  decodeInto(data,offset,out,outOffset=0) {
    const k=this.count,n=this.endpoints,last=this.days-1,top=this.top,L=this.limbs,B=this.binomials,rank=this.rank;
    if(data.length<offset+this.byteLength)throw new RangeError('Truncated record');
    this.readRank(data,offset);
    let upper=top;
    if(L===2){
      const G=this.guess,S=1<<GUESS_BITS;
      let lo=rank[0],hi=rank[1];
      for(let j=n-1;j>0;j--){
        // start at the guess for the rank's bucket, then step up exactly
        const len=hi?64-Math.clz32(hi):(lo?32-Math.clz32(lo):0);
        let bucket;
        if(len<=GUESS_BITS)bucket=len*S+lo;
        else{const sh=len-1-GUESS_BITS,v=sh>=32?hi>>>(sh-32):sh?(lo>>>sh)|(hi<<(32-sh)):lo;bucket=len*S+(v&(S-1));}
        const row=j*top;let b=G[j*GUESS_ROW+bucket];
        if(b>upper-1)b=upper-1;
        while(b+1<upper){const at=(row+b+1)*2,h=B[at+1];if(h<hi||(h===hi&&B[at]<=lo))b++;else break;}
        const at=(row+b)*2,l=B[at];
        hi-=B[at+1];if(lo<l){lo+=4294967296-l;hi--;}else lo-=l;
        const i=n-1-j,date=last-(b-j);
        if(i<k)out[outOffset+2*i]=date;else out[outOffset+2*(n-1-i)+1]=date;
        upper=b;
      }
      // the last endpoint: C(b, 1) = b, so b is the remaining rank
      if(hi||lo>=upper)throw new RangeError('Invalid interval record');
      const i=n-1,date=last-lo;
      if(i<k)out[outOffset+2*i]=date;else out[outOffset+2*(n-1-i)+1]=date;
      return out;
    }
    for(let j=n-1;j>=0;j--){
      // the largest b in [j, upper) with C(b, j+1) <= rank
      const row=j*top;let low=j,high=upper-1;
      while(low<high){
        const mid=(low+high+1)>>>1,at=(row+mid)*L;
        let le=true;
        for(let l=L-1;l>=0;l--){const c=B[at+l],r=rank[l];if(c!==r){le=c<r;break;}}
        if(le)low=mid;else high=mid-1;
      }
      const at=(row+low)*L;let borrow=0;
      for(let l=0;l<L;l++){const d=rank[l]-B[at+l]-borrow;borrow=d<0?1:0;rank[l]=d>>>0;}
      // a'_j = low - j, so a_(n-1-j) = last - a'_j
      const i=n-1-j,date=last-(low-j);
      if(i<k)out[outOffset+2*i]=date;else out[outOffset+2*(n-1-i)+1]=date;
      upper=low;
    }
    for(let l=0;l<L;l++)if(rank[l])throw new RangeError('Invalid interval record');
    return out;
  }
}
