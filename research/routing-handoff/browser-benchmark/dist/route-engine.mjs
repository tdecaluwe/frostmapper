export const PAIRS = [
  [10,33,90,66],[33,10,66,90],[16,50,83,50],[83,15,15,80],
  [12,12,84,85],[17,81,89,32],[31,42,49,54],[73,27,61,41],
  [18,75,39,64],[56,76,79,85],[27,15,65,34],[78,49,46,74],
];
export const STEP = 8;
const DIAG = STEP * Math.SQRT2;
const WEIGHT = 24;
const GRADE = 26.79491924311227;
const DX = [1,0,1,-1,-1,0,-1,1];
const DY = [0,1,1,1,0,-1,-1,-1];
const PAGE = 32;
const PAGE_AREA = PAGE * PAGE;
export const TILE = 256;
const DIAGONAL = [false,false,true,true,false,false,true,true];

export function endpoints(n, pair) {
  const [sx,sy,gx,gy] = PAIRS[pair].map(value => Math.floor(value * (n - 1) / 100));
  return [sy*n+sx, gy*n+gx];
}

export function cpuTileRanges(z, n, progress = () => {}) {
  const across = Math.ceil(n / TILE);
  const ranges = new Float32Array(across * across * 2);
  for (let y = 0; y < across; y++) {
    for (let x = 0; x < across; x++) {
      let low = Infinity, high = -Infinity;
      for (let yy = y*TILE; yy < Math.min(n,(y+1)*TILE); yy++) {
        const end = yy*n + Math.min(n,(x+1)*TILE);
        for (let at = yy*n+x*TILE; at < end; at++) {
          const v = z[at];
          if (v < low) low = v;
          if (v > high) high = v;
        }
      }
      const i = 2*(y*across+x);
      ranges[i] = low; ranges[i+1] = high;
    }
    progress((y+1)*across);
  }
  return ranges;
}

// The tile-only fixture preserves the Float32 samples in each tile. Padding
// repeats a real sample of the same tile, so it cannot change its extrema.
export function cpuPackedTileRanges(z,n,progress=()=>{}) {
  const across=Math.ceil(n/TILE), tileSamples=TILE*TILE;
  const ranges=new Float32Array(across*across*2);
  for(let tile=0;tile<across*across;tile++) {
    let lo=Infinity, hi=-Infinity;
    const first=tile*tileSamples;
    for(let i=first;i<first+tileSamples;i++) {
      const h=z[i];
      if(h<lo)lo=h;
      if(h>hi)hi=h;
    }
    ranges[2*tile]=lo;
    ranges[2*tile+1]=hi;
    if((tile+1)%across===0)progress(tile+1);
  }
  return ranges;
}

const keyBuffer = new ArrayBuffer(8);
const keyFloat = new Float64Array(keyBuffer);
const keyBits = new Uint32Array(keyBuffer);
class Bucket {
  values = new Float64Array(0);
  nodes = new Uint32Array(0);
  length = 0;
  push(value, node) {
    if (this.length === this.values.length) {
      const capacity = Math.max(32, this.length * 2);
      const values = new Float64Array(capacity);
      const nodes = new Uint32Array(capacity);
      values.set(this.values); nodes.set(this.nodes);
      this.values = values; this.nodes = nodes;
    }
    this.values[this.length] = value;
    this.nodes[this.length++] = node;
  }
}
class RadixQueue {
  buckets = Array.from({length:65}, () => new Bucket());
  lo = 0;
  hi = 0;
  length = 0;
  peak = 0;
  bucket(cost) {
    keyFloat[0] = cost;
    const hi = keyBits[1] ^ this.hi;
    return hi ? 64-Math.clz32(hi) : 32-Math.clz32(keyBits[0]^this.lo);
  }
  push(cost, node) {
    this.buckets[this.bucket(cost)].push(cost,node);
    this.length++;
    if (this.length > this.peak) this.peak = this.length;
  }
  peek() {
    const zero = this.buckets[0];
    if (!zero.length) {
      let i = 1;
      while (!this.buckets[i].length) i++;
      const b = this.buckets[i];
      let min = b.values[0];
      for (let j=1; j<b.length; j++) if (b.values[j] < min) min = b.values[j];
      keyFloat[0] = min;
      this.lo = keyBits[0]; this.hi = keyBits[1];
      for (let j=0; j<b.length; j++) {
        const cost = b.values[j];
        this.buckets[this.bucket(cost)].push(cost,b.nodes[j]);
      }
      b.length = 0;
    }
    this.cost = zero.values[zero.length-1];
    this.node = zero.nodes[zero.length-1];
  }
  pop() { this.buckets[0].length--; this.length--; }
  allocatedBytes() { return this.buckets.reduce((sum, b) => sum+b.values.byteLength+b.nodes.byteLength,0); }
}

function penalty(grade) {
  const q = grade/GRADE;
  return Math.expm1(Math.min(650,Math.LN2*q*q*q*q));
}
function edge(dz, step, a, b) { return (step+WEIGHT*dz)*(1+(a+b)/2); }
function octile(x, y) {
  const d = Math.min(x,y);
  return d*DIAG+(Math.max(x,y)-d)*STEP;
}
function pageOf(x,y,across) { return (y>>5)*across+(x>>5); }
function position(x,y) { return (y&31)*PAGE+(x&31); }

class TerrainPages {
  constructor(z,n,capacity=4096) {
    this.z = z; this.n = n; this.across = Math.ceil(n/PAGE);
    this.lookup = new Int32Array(this.across*this.across).fill(-1);
    this.cache = new Array(capacity);
    this.next = 0;
    this.loads = 0;
  }
  get(id) {
    const at = this.lookup[id];
    if (at >= 0) return this.cache[at].data;
    const slot = this.next++ % this.cache.length;
    let entry = this.cache[slot];
    if (entry) this.lookup[entry.id] = -1;
    else this.cache[slot] = entry = {data:new Float64Array(PAGE_AREA), id};
    this.lookup[id] = slot; entry.id = id; this.loads++;
    entry.data.fill(-1);
    return entry.data;
  }
  sample(id,i,x,y) {
    return this.samplePage(this.get(id),i,x,y);
  }
  samplePage(data,i,x,y) {
    const cached=data[i];
    if(cached>=0) return cached;
    const {z,n}=this;
    const xm=Math.max(0,x-1), xp=Math.min(n-1,x+1);
    const ym=Math.max(0,y-1), yp=Math.min(n-1,y+1);
    const dx=(z[y*n+xp]-z[y*n+xm])/((xp-xm)*STEP);
    const dy=(z[yp*n+x]-z[ym*n+x])/((yp-ym)*STEP);
    return data[i]=penalty(100*Math.sqrt(dx*dx+dy*dy));
  }
}

function tileThrough(ranges,n,sx,sy,gx,gy,sz,gz) {
  const across = Math.ceil(n/TILE);
  const lower = new Float64Array(across*across);
  for(let y=0; y<across; y++) for(let x=0; x<across; x++) {
    const left=x*TILE, top=y*TILE, right=Math.min(n-1,left+TILE-1), bottom=Math.min(n-1,top+TILE-1);
    const i=y*across+x, low=ranges[2*i], high=ranges[2*i+1];
    const floor = (xx,yy,zz) => octile(Math.max(0,left-xx,xx-right),Math.max(0,top-yy,yy-bottom))
      + WEIGHT*Math.max(0,low-zz,zz-high);
    lower[i] = (floor(sx,sy,sz)+floor(gx,gy,gz))*(1-1e-12);
  }
  return lower;
}

function findOptimalRoute(z, n, start, goal, ranges, terrain, progress) {
  if(start===goal) throw new Error("The route endpoints must be distinct.");
  const began = performance.now();
  let firstRouteMs = null;
  const priorLoads=terrain.loads;
  const across = terrain.across;
  const labels = [new Array(across*across),new Array(across*across)];
  const queues = [new RadixQueue(),new RadixQueue()];
  const targets = [start,goal];
  const ex = targets.map(u=>u%n), ey = targets.map(u=>Math.floor(u/n));
  const ez = targets.map(u=>z[u]);
  const expanded = [0,0];
  const tileAcross = Math.ceil(n/TILE);
  const bound = tileThrough(ranges,n,ex[0],ey[0],ex[1],ey[1],ez[0],ez[1]);
  let allocated = 0;
  let best = Infinity, meet = -1, pruned = 0, tilePruned = 0;
  let nextProgress = 131072;
  const labelPage = (d,p) => {
    let page = labels[d][p];
    if (!page) {
      page = {cost:new Float64Array(PAGE_AREA).fill(Infinity), parent:new Uint8Array(PAGE_AREA).fill(255)};
      labels[d][p] = page; allocated++;
    }
    return page;
  };
  // Encode grid coordinates in queue entries so reading a queue head
  // needs no integer division by the raster width.
  const shift=Math.ceil(Math.log2(n)), mask=(1<<shift)-1;
  const ready=[false,false];
  for(let d=0;d<2;d++) {
    labelPage(d,pageOf(ex[d],ey[d],across)).cost[position(ex[d],ey[d])]=0;
    queues[d].push(0,(ey[d]<<shift)|ex[d]);
  }
  for (;;) {
    for(let d=0;d<2;d++){
      if(ready[d])continue;
      const q=queues[d];
      while(q.length) {
        q.peek();
        const x=q.node&mask,y=q.node>>>shift;
        if(q.cost===labels[d][pageOf(x,y,across)].cost[position(x,y)]) {
          ready[d]=true;
          break;
        }
        q.pop();
      }
    }
    if (!ready[0] || !ready[1] || queues[0].cost+queues[1].cost >= best) break;
    const d=expanded[0]<=expanded[1]?0:1;
    const q=queues[d], x=q.node&mask,y=q.node>>>shift,g=q.cost,other=1-d;
    q.pop();ready[d]=false;expanded[d]++;
    const visited=expanded[0]+expanded[1];
    if (visited>=nextProgress) {
      progress({nodesVisited:visited, elapsedMs:performance.now()-began, fineLabelPages:allocated,
        terrainPagesLoaded:terrain.loads-priorLoads, bestCost:Number.isFinite(best)?best:null, firstRouteMs});
      nextProgress=visited+131072;
    }
    const u=y*n+x,height=z[u];
    if(best<Infinity) {
      const limit=best*(1+1e-12);
      if (bound[(y>>8)*tileAcross+(x>>8)]>limit) {tilePruned++;continue;}
      if (g+(octile(Math.abs(x-ex[other]),Math.abs(y-ey[other]))+WEIGHT*Math.abs(height-ez[other]))*(1-1e-12)>limit) {pruned++;continue;}
    }
    const p=pageOf(x,y,across),i=position(x,y);
    const center=terrain.get(p), a=terrain.samplePage(center,i,x,y);
    const own=labels[d], opposite=labels[other];
    const withinPage=(x&31)!==0&&(x&31)!==31&&(y&31)!==0&&(y&31)!==31;
    const insideRaster=x>0&&x<n-1&&y>0&&y<n-1;
    for(let k=0;k<8;k++) {
      const xx=x+DX[k], yy=y+DY[k];
      if(!insideRaster&&(xx<0||xx>=n||yy<0||yy>=n)) continue;
      const id=withinPage?p:pageOf(xx,yy,across),j=withinPage?i+DY[k]*PAGE+DX[k]:position(xx,yy);
      let page=own[id];
      const old=page?page.cost[j]:Infinity;
      if(g>=old) continue;
      const v=yy*n+xx;
      const b=withinPage?terrain.samplePage(center,j,xx,yy):terrain.sample(id,j,xx,yy);
      const next=g+edge(Math.abs(height-z[v]),DIAGONAL[k]?DIAG:STEP,a,b);
      if(next>=old) continue;
      const cross=opposite[id];
      const candidate=next+(cross?cross.cost[j]:Infinity);
      if(candidate<best){
        if(best===Infinity)firstRouteMs=performance.now()-began;
        best=candidate;meet=v;
      }
      if(!page)page=labelPage(d,id);
      page.cost[j]=next;page.parent[j]=k;
      q.push(next,(yy<<shift)|xx);
    }
  }
  if(meet<0) throw new Error("No route found.");
  const searchMs=performance.now()-began;
  // Walk each predecessor chain and rescore original edges. Only display
  // geometry is thinned on extremely long floating-point ties.
  let pointCount=1, distanceM=0, score=0;
  const trace = (d, stride, emit) => {
    let v=meet, at=0;
    emit(v);
    for (; v!==targets[d];) {
      const x=v%n,y=Math.floor(v/n),p=pageOf(x,y,across),i=position(x,y);
      const k=labels[d][p].parent[i];
      if(k>7 || at>=z.length) throw new Error("Invalid route predecessor chain.");
      const px=x-DX[k], py=y-DY[k], u=py*n+px, length=DIAGONAL[k]?DIAG:STEP;
      if(!stride) {
        const a=terrain.sample(p,i,x,y), b=terrain.sample(pageOf(px,py,across),position(px,py),px,py);
        score+=edge(Math.abs(z[v]-z[u]),length,a,b);
        distanceM+=length;
      }
      v=u; at++;
      if (!stride || at%stride===0 || v===targets[d]) emit(v);
    }
  };
  const count=()=>{pointCount++};
  trace(0,0,count); trace(1,0,count); pointCount-=2;
  if(Math.abs(score-best)>1e-10*best) throw new Error("Route witness disagrees with the search cost.");
  const displayStride=Math.max(1,Math.ceil(pointCount/12000));
  const first=[], last=[];
  trace(0,displayStride,v=>first.push(v));
  trace(1,displayStride,v=>last.push(v));
  first.reverse(); last.shift();
  const geometry=Uint32Array.from(first.concat(last));
  return {geometry, stats:{cost:best, witnessCost:score, routeKm:distanceM/1000, pointCount, displayStride,
    searchMs, verificationMs:performance.now()-began-searchMs, firstRouteMs,
    nodesVisited:expanded[0]+expanded[1], nodesForward:expanded[0], nodesBackward:expanded[1],
    fineLabelPages:allocated, terrainPagesLoaded:terrain.loads-priorLoads, prunedNodes:pruned, tilePrunedNodes:tilePruned,
    queuePeak:queues.map(q=>q.peak), searchBufferBytes:allocated*PAGE_AREA*9+queues[0].allocatedBytes()+queues[1].allocatedBytes()
      +Math.min(terrain.loads,terrain.cache.length)*PAGE_AREA*8}};
}

// A distance-ordered witness search is allowed to discard alternatives with
// a more expensive prefix. It supplies a candidate only. The cost search
// above still certifies the optimum, and the witness is rescored against it.
function shorterWitness(z,n,start,goal,optimalCost,terrain,progress) {
  const started=performance.now();
  const priorLoads=terrain.loads;
  const across=terrain.across;
  const gx=goal%n, gy=Math.floor(goal/n);
  const distanceFloor=(x,y)=>{
    const dx=Math.abs(x-gx),dy=Math.abs(y-gy),diagonal=Math.min(dx,dy);
    return diagonal*11314+(Math.max(dx,dy)-diagonal)*8000;
  };
  const labels=new Array(across*across);
  const queue=new RadixQueue();
  const budget=optimalCost*(1+1e-12);
  let allocated=0;
  const labelPage=id=>{
    if(!labels[id]) {
      labels[id]={length:new Float64Array(PAGE_AREA).fill(Infinity),
        cost:new Float64Array(PAGE_AREA),parent:new Uint8Array(PAGE_AREA).fill(255)};
      allocated++;
    }
    return labels[id];
  };
  const sx=start%n,sy=Math.floor(start/n);
  labelPage(pageOf(sx,sy,across)).length[position(sx,sy)]=0;
  queue.push(distanceFloor(sx,sy),start);
  let nodesVisited=0;
  const measurements=()=>({nodesVisited,elapsedMs:performance.now()-started,fineLabelPages:allocated,
    terrainPagesLoaded:terrain.loads-priorLoads,queuePeak:queue.peak,searchBufferBytes:allocated*PAGE_AREA*17+
      queue.allocatedBytes()+Math.min(terrain.loads,terrain.cache.length)*PAGE_AREA*8});
  while(queue.length && nodesVisited<2000000) {
    queue.peek();
    const u=queue.node,f=queue.cost,x=u%n,y=Math.floor(u/n),id=pageOf(x,y,across),i=position(x,y);
    const page=labels[id], length=page.length[i], cost=page.cost[i];
    queue.pop();
    if(f!==length+distanceFloor(x,y))continue;
    nodesVisited++;
    if(nodesVisited%131072===0)progress(measurements());
    if(u===goal) {
      const points=[goal];
      let v=goal, score=0, distanceM=0;
      // Recover true edge lengths and costs, independent of the integer
      // distance priorities used only during the witness search.
      for(let xx=gx,yy=gy;v!==start;) {
        const p=pageOf(xx,yy,across),j=position(xx,yy),k=labels[p].parent[j];
        if(k>7||points.length>z.length)throw new Error("Invalid shorter route predecessor chain.");
        const px=xx-DX[k],py=yy-DY[k],parent=py*n+px;
        const step=DIAGONAL[k]?DIAG:STEP;
        score+=edge(Math.abs(z[v]-z[parent]),step,terrain.sample(p,j,xx,yy),
          terrain.sample(pageOf(px,py,across),position(px,py),px,py));
        distanceM+=step;
        points.push(parent);v=parent;xx=px;yy=py;
      }
      if(Math.abs(score/optimalCost-1)>1e-11)return {metrics:measurements()};
      points.reverse();
      const displayStride=Math.max(1,Math.ceil(points.length/12000));
      const geometry=Uint32Array.from(points.filter((_,i)=>i%displayStride===0||i===points.length-1));
      return {metrics:measurements(),witness:{geometry,witnessCost:score,routeKm:distanceM/1000,
        pointCount:points.length,displayStride}};
    }
    const a=terrain.sample(id,i,x,y);
    for(let k=0;k<8;k++){
      const xx=x+DX[k],yy=y+DY[k];
      if(xx<0||xx>=n||yy<0||yy>=n)continue;
      const p=pageOf(xx,yy,across),j=position(xx,yy),v=yy*n+xx;
      const nextLength=length+(DIAGONAL[k]?11314:8000);
      if(nextLength>=(labels[p]?.length[j]??Infinity))continue;
      const nextCost=cost+edge(Math.abs(z[u]-z[v]),DIAGONAL[k]?DIAG:STEP,a,terrain.sample(p,j,xx,yy));
      if(nextCost>budget)continue;
      const next=labelPage(p);
      next.length[j]=nextLength;next.cost[j]=nextCost;next.parent[j]=k;
      queue.push(nextLength+distanceFloor(xx,yy),v);
    }
  }
  return {metrics:measurements()};
}

function solveRoute(z,n,start,goal,ranges,terrain,progress) {
  const result=findOptimalRoute(z,n,start,goal,ranges,terrain,progress);
  const stats=result.stats;
  const straightKm=Math.hypot(start%n-goal%n,Math.floor(start/n)-Math.floor(goal/n))*STEP/1000;
  if(stats.routeKm<=straightKm*20)return result;
  const originalKm=stats.routeKm;
  progress({phase:"shorter-witness",nodesVisited:stats.nodesVisited,elapsedMs:stats.searchMs+stats.verificationMs,
    fineLabelPages:stats.fineLabelPages,terrainPagesLoaded:stats.terrainPagesLoaded});
  const attempts=[];
  const total={nodesVisited:0,elapsedMs:0,fineLabelPages:0,terrainPagesLoaded:0,searchBufferBytes:0};
  const add=({metrics},direction)=>{
    attempts.push({direction,...metrics});
    for(const key of ["nodesVisited","elapsedMs","fineLabelPages","terrainPagesLoaded"]) total[key]+=metrics[key];
    total.searchBufferBytes=Math.max(total.searchBufferBytes,metrics.searchBufferBytes);
  };
  const update=extra=>progress({...extra,phase:"shorter-witness",
    nodesVisited:stats.nodesVisited+total.nodesVisited+extra.nodesVisited,
    fineLabelPages:stats.fineLabelPages+total.fineLabelPages+extra.fineLabelPages,
    terrainPagesLoaded:stats.terrainPagesLoaded+total.terrainPagesLoaded+extra.terrainPagesLoaded,
    elapsedMs:stats.searchMs+stats.verificationMs+total.elapsedMs+extra.elapsedMs});
  let candidate=shorterWitness(z,n,start,goal,stats.cost,terrain,update);
  add(candidate,"forward");
  if(!candidate.witness||candidate.witness.routeKm>=originalKm) {
    candidate=shorterWitness(z,n,goal,start,stats.cost,terrain,update);
    add(candidate,"reverse");
    candidate.witness?.geometry.reverse();
  }
  const witness=candidate.witness;
  const accepted=!!witness&&witness.routeKm<originalKm;
  stats.shorterWitness={originalKm,accepted,attempts,...total};
  stats.nodesVisited+=total.nodesVisited;
  stats.fineLabelPages+=total.fineLabelPages;
  stats.terrainPagesLoaded+=total.terrainPagesLoaded;
  stats.searchBufferBytes=Math.max(stats.searchBufferBytes,total.searchBufferBytes);
  if(accepted){
    const {geometry,...verified}=witness;
    Object.assign(stats,verified);
    result.geometry=geometry;
  }
  return result;
}

export function createRouteRunner(z,n,ranges) {
  const terrain=new TerrainPages(z,n);
  return (start,goal,progress=()=>{})=>solveRoute(z,n,start,goal,ranges,terrain,progress);
}

export function findRoute(z,n,start,goal,ranges,progress) {
  return createRouteRunner(z,n,ranges)(start,goal,progress);
}
