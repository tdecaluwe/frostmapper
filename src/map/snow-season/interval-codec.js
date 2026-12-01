/** Fixed-length ordered endpoints. Snow years use five half-open intervals. */
// Bounded 52-bit arithmetic state, no ranks, tables, or BigInts.
const falling=(t,o)=>{let p=t;for(let j=1;j<o;j++)p*=t-j;return p;};
// The coder's 52-bit range: its top, half, quarter and three quarters.
const TOP=4503599627370495,HALF=2251799813685248,QUARTER=1125899906842624,THREE_QUARTERS=3377699720527872;

export class NestedIntervalCodec {
  constructor(count, days=365) {
    if (!Number.isInteger(count) || count<1 || count>100 || ![365,366,367].includes(days)) throw new RangeError('Unsupported format');
    this.count=count;
    this.days=days;
    this.endpoints=2*count;
    let logStates=0;
    for(let j=1;j<=this.endpoints;j++)logStates+=Math.log2((days-1+j)/j);
    this.bitLength=Math.ceil(logStates);
    this.byteLength=Math.ceil(this.bitLength/8);
    // Select a tail size whose worst-case rounding loss fits the format's
    // unused code space. This depends only on count/year, never on the data.
    const margin=1-2**(logStates-this.bitLength),N=days-1+this.endpoints;
    this.tail=Math.min(6,this.endpoints);
    for(;;){
      let states=1;
      for(let j=1;j<=this.tail;j++)states=states*(days-1+j)/j;
      const loss=(4*states+4*N*N+4*(this.tail-1))/1125899906842624;
      if(loss<margin)break;
      if(--this.tail<1)throw new Error('Insufficient precision');
    }
  }

  /** The record of `intervals` ([[start, end], ...], nested). */
  encode(intervals) {
    const data=new Uint8Array(this.byteLength);
    this.encodeInto(intervals,data,0);
    return data;
  }

  /** Writes the record into data[offset ... offset+byteLength), which must
   * be zero. Same bits as encode. */
  encodeInto(intervals,data,offset=0) {
    const k=this.count,n=this.endpoints,B=this.bitLength,tail=this.tail;
    if(intervals.length!==k)throw new RangeError('Incorrect interval count');
    for(let i=0;i<k;i++){
      const [s,e]=intervals[i];
      if(!Number.isInteger(s)||!Number.isInteger(e)||s<0||e>=this.days||s>e||
         (i&&(s<intervals[i-1][0]||e>intervals[i-1][1])))throw new RangeError('Invalid nesting');
    }
    // The arithmetic coder's state; bits are written inline (put = one bit,
    // emit = a bit and the pending opposite bits).
    let bitIndex=0,sticky=0,lo=0,hi=TOP,pending=0,o=n,z=this.days-1,previous=0;
    // A zero run is simply the difference between successive endpoint dates.
    for(let i=0;i<n && z && o;i++){
      const date=i<k?intervals[i][0]:intervals[n-1-i][1];
      const zeros=date-previous;
      previous=date;
      if(o<=tail && (o===1 || z>24*o)) {
        const base=lo,R=hi-lo+1,t=z+o;
        if(o===1){
          lo=base+Math.floor(R*(z-zeros)/(z+1));
          hi=base+Math.floor(R*(z-zeros+1)/(z+1))-1;
        }else{
          const den=falling(t,o);
          let a=t-zeros,upper=(falling(a,o))/den;
          a--;
          const lower=zeros===z?0:(falling(a,o))/den;
          lo=base+Math.floor(R*lower);hi=base+Math.floor(R*upper)-1;
        }
        o--;z-=zeros;
        if(lo>hi)throw new Error('Collapsed interval');
        for(;;){
          let b;
          if(hi<HALF)b=0;
          else if(lo>=HALF){b=1;lo-=HALF;hi-=HALF;}
          else if(lo>=QUARTER&&hi<THREE_QUARTERS){pending++;lo-=QUARTER;hi-=QUARTER;lo*=2;hi=hi*2+1;continue;}
          else break;
          if(bitIndex<B){if(b)data[offset+(bitIndex>>>3)]|=128>>>(bitIndex&7);}else sticky|=b;
          bitIndex++;
          for(;pending;pending--,bitIndex++){if(bitIndex<B){if(!b)data[offset+(bitIndex>>>3)]|=128>>>(bitIndex&7);}else sticky|=1-b;}
          lo*=2;hi=hi*2+1;
        }
        continue;
      }
      for(let j=0;j<=zeros;j++){
        if(!o||!z)break;
        const split=lo+Math.floor((hi-lo+1)*z/(o+z));
        if(j<zeros){hi=split-1;z--;}else{lo=split;o--;}
        for(;;){
          let b;
          if(hi<HALF)b=0;
          else if(lo>=HALF){b=1;lo-=HALF;hi-=HALF;}
          else if(lo>=QUARTER&&hi<THREE_QUARTERS){pending++;lo-=QUARTER;hi-=QUARTER;lo*=2;hi=hi*2+1;continue;}
          else break;
          if(bitIndex<B){if(b)data[offset+(bitIndex>>>3)]|=128>>>(bitIndex&7);}else sticky|=b;
          bitIndex++;
          for(;pending;pending--,bitIndex++){if(bitIndex<B){if(!b)data[offset+(bitIndex>>>3)]|=128>>>(bitIndex&7);}else sticky|=1-b;}
          lo*=2;hi=hi*2+1;
        }
      }
    }
    const last=Math.floor(lo/HALF);
    if(bitIndex<B){if(last)data[offset+(bitIndex>>>3)]|=128>>>(bitIndex&7);}else sticky|=last;
    bitIndex++;
    for(;pending;pending--,bitIndex++){if(bitIndex<B){if(!last)data[offset+(bitIndex>>>3)]|=128>>>(bitIndex&7);}else sticky|=1-last;}
    const remaining=B-bitIndex;
    if(remaining<0||remaining>51)throw new Error('Invalid termination width');
    for(let i=50;i>=51-remaining;i--,bitIndex++){if(Math.floor(lo/2**i)%2)data[offset+(bitIndex>>>3)]|=128>>>(bitIndex&7);}
    sticky|=Number(lo%2**(51-remaining)!==0);
    if(sticky){
      let i=B-1;
      for(;i>=0;i--){
        const mask=1<<(7-(i&7)),byte=offset+(i>>>3);
        if(!(data[byte]&mask)){data[byte]|=mask;break;}
        data[byte]&=~mask;
      }
      if(i<0)throw new Error('Point overflow');
    }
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
    const n=this.endpoints,k=this.count,B=this.bitLength,tail=this.tail,end=offset+this.byteLength;
    if(data.length<end)throw new RangeError('Truncated record');
    let bitIndex=52,lo=0,hi=TOP,o=n,z=this.days-1,position=0,j=0;
    let v=0;
    for(let i=0;i<6;i++)v=v*256+(offset+i<end?data[offset+i]:0);
    v=v*16+((offset+6<end?data[offset+6]:0)>>>4);
    if(B<52){const padding=2**(52-B);v=Math.floor(v/padding)*padding;}
    while(o){
      if(!z){
        for(;j<n;j++,position++){
          const date=position-j;
          if(j<k)out[outOffset+2*j]=date;else out[outOffset+2*(n-1-j)+1]=date;
        }
        break;
      }
      if(o<=tail && (o===1 || z>24*o)){
        const base=lo,R=hi-lo+1,t=z+o;
        let gap;
        if(o===1){
          gap=z-Math.floor(((v-base+1)*(z+1)-1)/R);
          // The estimate's product may exceed 53 bits; correct it against the
          // exact same boundaries used by the encoder (at most one step).
          while(gap<z && v<base+Math.floor(R*(z-gap)/(z+1)))gap++;
          while(gap>0 && v>=base+Math.floor(R*(z-gap+1)/(z+1)))gap--;
          lo=base+Math.floor(R*(z-gap)/(z+1));
          hi=base+Math.floor(R*(z-gap+1)/(z+1))-1;
        }else{
          const den=falling(t,o);
          let left=0,right=z;
          while(left<right){
            const middle=(left+right+1)>>>1;
            if(v<base+Math.floor(R*(falling(t-middle,o)/den)))left=middle;else right=middle-1;
          }
          gap=left;
          const upper=falling(t-gap,o)/den,lower=gap===z?0:falling(t-gap-1,o)/den;
          lo=base+Math.floor(R*lower);hi=base+Math.floor(R*upper)-1;
        }
        position+=gap;z-=gap;o--;
        const date=position-j;
        if(j<k)out[outOffset+2*j]=date;else out[outOffset+2*(n-1-j)+1]=date;
        j++;position++;
        if(!o)break;
      }else{
        const split=lo+Math.floor((hi-lo+1)*z/(o+z));
        if(v<split){hi=split-1;z--;}
        else{
          lo=split;o--;
          const date=position-j;
          if(j<k)out[outOffset+2*j]=date;else out[outOffset+2*(n-1-j)+1]=date;
          j++;
        }
        position++;
        if(!o)break;
      }
      for(;;){
        if(hi<HALF){}
        else if(lo>=HALF){lo-=HALF;hi-=HALF;v-=HALF;}
        else if(lo>=QUARTER&&hi<THREE_QUARTERS){lo-=QUARTER;hi-=QUARTER;v-=QUARTER;}
        else break;
        lo*=2;hi=hi*2+1;
        v=v*2+(bitIndex<B?(data[offset+(bitIndex>>>3)]>>>(7-(bitIndex&7)))&1:0);bitIndex++;
      }
    }
    return out;
  }
}
