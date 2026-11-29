// Which tiles of a layer are stored, as mask tiles: one bit per tile, in
// blocks of 256×256 tiles of one zoom. A block of zoom z is a mask tile of
// zoom z-8 (block x/y = tile x/y >> 8), 8 KiB each; a region of a few
// thousand km² downloaded to zoom 18 needs a few dozen.
//
// Only the stored bits are persisted (tile-store.js). "Has stored tiles
// below" bits, which let walkers skip empty subtrees, are derived on load and
// kept up to date on add; removals leave them set (a conservative hint).
const SHIFT=8,SIZE=1<<SHIFT,WORDS=SIZE*SIZE/32

export class BitPlane{
 constructor(){this.blocks=new Map()}
 static key(bx,by){return `${bx}/${by}`}
 locate(x,y){const bx=Math.floor(x/SIZE),by=Math.floor(y/SIZE),i=(y-by*SIZE)*SIZE+(x-bx*SIZE);return {key:BitPlane.key(bx,by),word:i>>>5,bit:1<<(i&31)}}
 has(x,y){const {key,word,bit}=this.locate(x,y),block=this.blocks.get(key);return !!block&&(block[word]&bit)!==0}
 /** Sets a bit; returns the block key if it changed. */
 set(x,y){const {key,word,bit}=this.locate(x,y);let block=this.blocks.get(key);if(!block){block=new Uint32Array(WORDS);this.blocks.set(key,block)}if(block[word]&bit)return null;block[word]|=bit;return key}
 unset(x,y){const {key,word,bit}=this.locate(x,y),block=this.blocks.get(key);if(!block||!(block[word]&bit))return null;block[word]&=~bit;return key}
 /** Set bits in the tile rectangle (inclusive). */
 countRect(minX,minY,maxX,maxY){
  let count=0
  for(const [bx,by,block] of this.blocksIn(minX,minY,maxX,maxY)){
   const x0=Math.max(minX-bx*SIZE,0),x1=Math.min(maxX-bx*SIZE,SIZE-1),y0=Math.max(minY-by*SIZE,0),y1=Math.min(maxY-by*SIZE,SIZE-1)
   for(let row=y0;row<=y1;row++){
    const base=row*SIZE
    for(let w=(base+x0)>>>5;w<=(base+x1)>>>5;w++){
     let word=block[w];if(!word)continue
     const first=w*32,lo=Math.max(base+x0-first,0),hi=Math.min(base+x1-first,31)
     if(lo>0||hi<31)word&=(hi===31?0xffffffff:((1<<(hi+1))-1))&~((1<<lo)-1)
     count+=popcount(word)
    }
   }
  }
  return count
 }
 *tilesInRect(minX,minY,maxX,maxY){
  for(const [bx,by,block] of this.blocksIn(minX,minY,maxX,maxY)){
   const x0=Math.max(minX-bx*SIZE,0),x1=Math.min(maxX-bx*SIZE,SIZE-1),y0=Math.max(minY-by*SIZE,0),y1=Math.min(maxY-by*SIZE,SIZE-1)
   for(let row=y0;row<=y1;row++)for(let col=x0;col<=x1;col++){const i=row*SIZE+col;if(block[i>>>5]&(1<<(i&31)))yield [bx*SIZE+col,by*SIZE+row]}
  }
 }
 *blocksIn(minX,minY,maxX,maxY){
  const bx0=Math.floor(minX/SIZE),bx1=Math.floor(maxX/SIZE),by0=Math.floor(minY/SIZE),by1=Math.floor(maxY/SIZE)
  // Large rectangles: visit existing blocks rather than every block position.
  if((bx1-bx0+1)*(by1-by0+1)>this.blocks.size){for(const [key,block] of this.blocks){const [bx,by]=key.split('/').map(Number);if(bx>=bx0&&bx<=bx1&&by>=by0&&by<=by1)yield [bx,by,block]}return}
  for(let bx=bx0;bx<=bx1;bx++)for(let by=by0;by<=by1;by++){const block=this.blocks.get(BitPlane.key(bx,by));if(block)yield [bx,by,block]}
 }
 *setBits(){for(const [key,block] of this.blocks){const [bx,by]=key.split('/').map(Number);for(let w=0;w<WORDS;w++){let word=block[w];while(word){const b=31-Math.clz32(word&-word);word&=word-1;const i=w*32+b;yield [bx*SIZE+(i&(SIZE-1)),by*SIZE+(i>>>SHIFT)]}}}}
}

function popcount(v){v=v-((v>>>1)&0x55555555);v=(v&0x33333333)+((v>>>2)&0x33333333);return (((v+(v>>>4))&0x0f0f0f0f)*0x01010101)>>>24}

export class StoredTileIndex{
 constructor(){this.stored=new Map();this.below=new Map();this.count=0;this.dirty=new Set()}
 plane(map,z){let plane=map.get(z);if(!plane){plane=new BitPlane();map.set(z,plane)}return plane}
 has(z,x,y){return this.stored.get(z)?.has(x,y)??false}
 hasBelow(z,x,y){return this.below.get(z)?.has(x,y)??false}
 add(z,x,y){
  const key=this.plane(this.stored,z).set(x,y);if(!key)return false
  this.count++;this.dirty.add(`${z}/${key}`);this.markAncestors(z,x,y);return true
 }
 remove(z,x,y){const key=this.stored.get(z)?.unset(x,y);if(!key)return false;this.count--;this.dirty.add(`${z}/${key}`);return true}
 markAncestors(z,x,y){for(let pz=z-1,px=Math.floor(x/2),py=Math.floor(y/2);pz>=0;pz--,px=Math.floor(px/2),py=Math.floor(py/2))if(!this.plane(this.below,pz).set(px,py))break}
 countRect(z,minX,minY,maxX,maxY){return this.stored.get(z)?.countRect(minX,minY,maxX,maxY)??0}
 *tilesInRect(z,minX,minY,maxX,maxY){const plane=this.stored.get(z);if(plane)for(const [x,y] of plane.tilesInRect(minX,minY,maxX,maxY))yield [z,x,y]}
 // Persistence: mask tiles by "z/bx/by".
 blockKeys(){return [...this.stored].flatMap(([z,plane])=>[...plane.blocks.keys()].map(key=>`${z}/${key}`))}
 block(key){const [z,bx,by]=key.split('/');return this.stored.get(Number(z))?.blocks.get(`${bx}/${by}`)}
 takeDirty(){const keys=[...this.dirty];this.dirty.clear();return keys}
 /** Restores persisted mask tiles and derives the "below" hints and count. */
 static fromBlocks(entries){
  const index=new StoredTileIndex()
  for(const [key,buffer] of entries){
   const [z,bx,by]=key.split('/').map(Number),block=new Uint32Array(buffer)
   if(block.length!==WORDS)continue
   index.plane(index.stored,z).blocks.set(BitPlane.key(bx,by),block)
   for(let w=0;w<WORDS;w++)index.count+=popcount(block[w])
  }
  for(const [z,plane] of index.stored){
   // Mark the parent of each set bit once per block.
   const parents=new Set()
   for(const [x,y] of plane.setBits()){const key=`${Math.floor(x/2)}/${Math.floor(y/2)}`;if(parents.has(key))continue;parents.add(key);index.markAncestors(z,x,y)}
  }
  return index
 }
}
