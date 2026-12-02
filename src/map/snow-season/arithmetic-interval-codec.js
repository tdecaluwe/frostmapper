/** Reference only: the first nested interval codec, an arithmetic code over
 * the same uniform model as interval-codec.js (whose integer rank replaced
 * it, as it deflates smaller and needs no floating point). Fixed-length
 * ordered endpoints; snow years use five half-open intervals.
 *
 * Its state is 52-bit integers in doubles, and its results depend on how
 * JavaScript rounds their products and quotients; the WGSL port in
 * data/benchmarks/winter-codecs reproduces that rounding with integers.
 * Its decoder caches the runs of its bit-by-bit steps (RunNode), as the
 * coder's state at each endpoint depends only on the endpoints before it. */
// Bounded 52-bit arithmetic state, no ranks, tables, or BigInts.
const falling=(t,o)=>{let p=t;for(let j=1;j<o;j++)p*=t-j;return p;};
// survival(t,o)[g] = falling(t-g,o)/falling(t,o), the closed-form endpoint's
// boundaries for each gap g: the same doubles the coder computes, from a
// table (one per t and o, made on first use).
const survivals=[];
// With it, guess[b] (256 entries): a gap whose survival is near (b+.5)/256,
// where decoding starts its exact search.
function survival(t,o){
  const byT=survivals[o]??=[];
  let table=byT[t];
  if(!table){
    const den=falling(t,o);table=byT[t]=new Float64Array(t+1);
    for(let g=0;g<=t;g++)table[g]=falling(t-g,o)/den;
    // guess[b] for b/256 ≤ survival < (b+1)/256, and fine[b] for
    // b/65536 ≤ survival < (b+1)/65536 (the first bucket, where most gaps
    // of a steep survival fall).
    const guess=table.guess=new Uint16Array(256),fine=table.fine=new Uint16Array(256);
    for(let b=0,g=t;b<256;b++){while(g>0&&table[g]<(b+.5)/256)g--;guess[255-b]=g;}
    for(let b=0,g=t;b<256;b++){while(g>0&&table[g]<(b+.5)/65536)g--;fine[255-b]=g;}
  }
  return table;
}
// The coder's 52-bit range: its top, half, quarter and three quarters.
const TOP=4503599627370495,HALF=2251799813685248,QUARTER=1125899906842624,THREE_QUARTERS=3377699720527872;

// The decoder's state at the start of an endpoint depends only on the
// endpoints decoded before it, never on the code value: the value only
// decides each step. A run of bit-by-bit steps (zeros until the endpoint)
// from a given state therefore always meets the same splits and
// renormalisations. RunNode caches them, computed on first use, so a run is
// decided by comparing the code value with its splits (a search) instead of
// stepping through it; its children, by where the run ended, are the next
// endpoint's states. The first endpoint's node is shared by every record.
// Above a size limit nothing new is cached and decoding steps as usual.
const RUN=0,FILL=1,OTHER=2,CACHED_STEPS=1<<19;
// A renormalisation of r doublings, subtracting sub_i before the i-th:
// v → (v - D)·2^r + (the next r bits), with D = Σ sub_i / 2^(i-1). The
// subtractions are multiples of 2^50, so D is an exact integer (r ≤ 51).
// Returns {r, D} (r = 0: none) and updates state.lo/hi.
function renormalise(state){
  let {lo,hi}=state,r=0,D=0;
  for(;;){
    let sub;
    if(hi<HALF)sub=0;
    else if(lo>=HALF)sub=HALF;
    else if(lo>=QUARTER&&hi<THREE_QUARTERS)sub=QUARTER;
    else break;
    lo-=sub;hi-=sub;D+=sub/2**r;r++;
    lo*=2;hi=hi*2+1;
  }
  if(r>51)throw new Error('Renormalisation too long');
  state.lo=lo;state.hi=hi;
  return {r,D,scale:2**r};
}
// A record's code bits as 32-bit words (bits past its length B zero, and
// zero words after it): the next r bits from bit i (r ≤ 32) as an integer.
function take(W,i,r){
  const w=i>>>5,shift=i&31,x=shift?(W[w]<<shift)|(W[w+1]>>>(32-shift)):W[w];
  return r===32?x>>>0:x>>>(32-r);
}
// Any r ≤ 52.
const bits=(W,i,r)=>r>32?take(W,i,r-32)*4294967296+take(W,i+r-32,32):r?take(W,i,r):0;
class RunNode{
  constructor(codec,lo,hi,o,z,position,j,entry){
    Object.assign(this,{codec,lo,hi,o,z,position,j,entry});
    const tail=codec.tail;
    // OTHER: done, or a closed-form endpoint (the plain loop is fast there),
    // or past the cache limit.
    this.kind=!o?OTHER:!z?FILL:(o<=tail&&(o===1||z>24*o))||codec.cachedSteps>=CACHED_STEPS?OTHER:RUN;
    if(this.kind!==RUN)return;
    // Steps computed so far: split and hi before each step's decision; the
    // first step of each frame and the renormalisation that starts it.
    this.splits=[];this.his=[];this.starts=[0];this.ops=[null];this.children=new Map();
    this.cursor={lo,hi,z};this.ended=false;
  }
  // Computes steps until frame f is complete (or the run ends).
  frame(f){
    const codec=this.codec,o=this.o,cursor=this.cursor;
    while(!this.ended&&this.starts.length<=f+1){
      const z=cursor.z,split=cursor.lo+Math.floor((cursor.hi-cursor.lo+1)*z/(o+z));
      this.splits.push(split);this.his.push(cursor.hi);codec.cachedSteps++;
      cursor.hi=split-1;cursor.z--;
      if(!cursor.z){this.ended=true;break;}
      const ops=renormalise(cursor);
      if(ops.r){this.starts.push(this.splits.length);this.ops.push(ops);}
    }
  }
  // Every step a zero: the remaining endpoints all fall at the end.
  exhausted(){return this.fill??=new RunNode(this.codec,0,0,this.o,0,this.position+this.splits.length,this.j,null);}
  // The next endpoint's state after this run's endpoint at step m.
  child(m){
    let node=this.children.get(m);
    if(!node){
      const state={lo:this.splits[m],hi:this.his[m]},o=this.o-1,ops=o?renormalise(state):null;
      node=new RunNode(this.codec,state.lo,state.hi,o,this.z-m,this.position+m+1,this.j+1,ops);
      if(node.kind===RUN||this.codec.cachedSteps<CACHED_STEPS)this.children.set(m,node);
    }
    return node;
  }
}

export class ArithmeticIntervalCodec {
  constructor(count, days=365) {
    if (!Number.isInteger(count) || count<1 || count>100 || ![365,366,367].includes(days)) throw new RangeError('Unsupported format');
    this.count=count;
    this.days=days;
    this.root=null;this.cachedSteps=0;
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
    // The record as words for reading bits.
    const W=this.words??=new Uint32Array(Math.ceil((B+52)/32)+2);
    W.fill(0);
    for(let i=0,last=Math.ceil(B/8);i<last;i++)W[i>>>2]|=data[offset+i]<<(24-8*(i&3));
    if(B&31)W[B>>>5]&=~(0xffffffff>>>(B&31));
    // Cached runs (RunNode below): each decides a run of steps by search.
    // Stops at a state it doesn't cache; the loop below continues from there.
    let node=this.root??=new RunNode(this,0,TOP,n,this.days-1,0,0,null);
    for(;;){
      if(node.kind===FILL){
        for(j=node.j,position=node.position;j<n;j++,position++){
          const date=position-j;
          if(j<k)out[outOffset+2*j]=date;else out[outOffset+2*(n-1-j)+1]=date;
        }
        return out;
      }
      if(node.kind!==RUN){({lo,hi,o,z,position,j}=node);break;}
      // Steps of this run: renormalisations between them (frames) move v
      // along, reading bits; within a frame the splits decrease.
      let f=0,m=-1;
      for(;;){
        node.frame(f);
        const first=node.starts[f],next=f+1<node.starts.length?node.starts[f+1]:node.splits.length,splits=node.splits;
        if(v>=splits[first]){m=first;break;}
        if(v<splits[next-1]){
          if(f+1<node.starts.length){
            const {r,D,scale}=node.ops[f+1];
            v=(v-D)*scale+bits(W,bitIndex,r);bitIndex+=r;
            f++;continue;
          }
          break; // every step a zero: the run used up the remaining days
        }
        let low=first+1,high=next-1;
        while(low<high){const middle=(low+high)>>>1;if(v>=splits[middle])high=middle;else low=middle+1;}
        m=low;break;
      }
      if(m<0){node=node.exhausted();continue;}
      const date=node.position+m-node.j;
      if(node.j<k)out[outOffset+2*node.j]=date;else out[outOffset+2*(n-1-node.j)+1]=date;
      node=node.child(m);
      const entry=node.entry;
      if(entry&&entry.r){v=(v-entry.D)*entry.scale+bits(W,bitIndex,entry.r);bitIndex+=entry.r;}
    }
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
          // The largest gap in [0, z] whose boundary is above v (0 if none):
          // the boundaries fall as the gap grows, so exact steps from the
          // table's guess find what a binary search would.
          const S=survival(t,o);
          const q=(v-base)/R;
          gap=Math.min(z,q<1/256?S.fine[255-Math.floor(q*65536)]:S.guess[255-Math.min(255,Math.floor(q*256))]);
          while(gap<z&&v<base+Math.floor(R*S[gap+1]))gap++;
          while(gap>0&&!(v<base+Math.floor(R*S[gap])))gap--;
          const upper=S[gap],lower=gap===z?0:S[gap+1];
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
      // The new bits only add to v, so they are read at once at the end.
      let r=0;
      for(;;){
        if(hi<HALF){}
        else if(lo>=HALF){lo-=HALF;hi-=HALF;v-=HALF;}
        else if(lo>=QUARTER&&hi<THREE_QUARTERS){lo-=QUARTER;hi-=QUARTER;v-=QUARTER;}
        else break;
        lo*=2;hi=hi*2+1;v*=2;r++;
      }
      if(r){v+=bits(W,bitIndex,r);bitIndex+=r;}
    }
    return out;
  }
}
