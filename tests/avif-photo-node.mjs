import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {createEncoder} from '../src/offline/avif/fmavif.js'

const wasm=readFileSync(new URL('../src/offline/avif/tiny-cpp.wasm',import.meta.url))
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')

function fixtures(){
  let seed=12345
  const random=()=>((seed=Math.imul(seed,1664525)+1013904223)>>>24)
  const map=new Uint8Array(256*256*4),photo=map.slice()
  for(let y=0;y<256;y++)for(let x=0;x<256;x++){
    const i=(y*256+x)*4
    map.set((x+3*y)%43<3?[12,50,123,255]:[240,235,215,255],i)
    photo.set([x/2+random()/3,y/2+random()/3,(x+y)/4+random()/3,255],i)
  }
  return {map,photo}
}

test('photo search stays local to the frame and leaves maps and lossless coding unchanged',async()=>{
  const {map,photo}=fixtures()
  const codec=await createEncoder(wasm,{variant:'tiny-cpp'})
  // Reference hashes and sizes from the module at a0b1df0.
  const reference=await codec.encodeTile(map,{quality:70})
  assert.equal(hash(reference),'3e4976a2ce58c573a2b350d21027b2f400ae2b7c09767c59437d25c415098802')
  for(const [quality,limit] of [[10,593],[50,41123],[90,103431]]){
    const encoded=await codec.encodeTile(photo,{quality})
    assert.ok(encoded.length<=limit)
    assert.deepEqual(await codec.encodeTile(map,{quality:70}),reference)
    assert.deepEqual(await codec.encodeTile(photo,{quality}),encoded)
  }
  const lossless=await codec.encodeTile(photo,{quality:100})
  assert.equal(hash(lossless),'5ae6acecc10d281f32e18b46e84f86a802dfbe8744f47e722bb86ce5b9583c55')
})
